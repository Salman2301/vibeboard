// What a fresh clone needs to boot in captures: the env example's values without a real .env, local secrets for
// placeholders, folders moved out of / (LITEFS_DIR), and secrets a start failure named.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { autoEnv, isSecretKey, rememberSecret, secretNamedIn } from "../../../src/localenv/autoenv.ts";

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-autoenv-"));
  const dataDir = mkdtempSync(join(tmpdir(), "vibeboard-data-"));
  for (const [f, c] of Object.entries(files)) writeFileSync(join(root, f), c);
  return { input: { root, dataDir, seed: "prj_1" }, done: () => [root, dataDir].forEach((d) => rmSync(d, { recursive: true, force: true })) };
}

test("a clone with only .env.example boots on its values, with local secrets for placeholders and folders it can make", () => {
  const fx = fixture({ ".env.example": 'PORT=3000\nLITEFS_DIR="/litefs/data"\nDATABASE_URL="file:./data.db"\nSESSION_SECRET=\nAPP_SECRET="change-me"\nHONEYPOT_SECRET="super-duper-s3cret"\nGITHUB_CLIENT_ID="MOCK_ID"\n' });
  try {
    const env = autoEnv(fx.input);
    assert.equal(env.PORT, undefined, "vibeboard picks the port");
    assert.equal(env.DATABASE_URL, "file:./data.db");
    assert.match(env.SESSION_SECRET, /^[0-9a-f]{64}$/);
    assert.match(env.APP_SECRET, /^[0-9a-f]{64}$/);
    assert.equal(env.HONEYPOT_SECRET, "super-duper-s3cret", "a real-looking example value is kept");
    assert.equal(env.GITHUB_CLIENT_ID, "MOCK_ID");
    assert.ok(env.LITEFS_DIR.startsWith(fx.input.dataDir) && existsSync(env.LITEFS_DIR), "moved out of / and made");
    assert.deepEqual(autoEnv(fx.input), env, "stable across captures");
  } finally {
    fx.done();
  }
});

test("a repo with its own .env gets nothing from the example", () => {
  const fx = fixture({ ".env.example": "APP_SECRET=\n", ".env": "APP_SECRET=mine\n" });
  try {
    assert.deepEqual(autoEnv(fx.input), {});
  } finally {
    fx.done();
  }
});

test("a secret a start failure names is remembered once and given from then on", () => {
  const fx = fixture({});
  try {
    const msg = "web exited (code 1) before it was ready: 6 |  'APP_SECRET must be set to a non-empty secret and cannot use the default placeholder. '";
    assert.equal(secretNamedIn(msg), "APP_SECRET");
    assert.equal(secretNamedIn("throw new Error('POSTGRES_URL environment variable is not set')"), null, "a URL cannot be made up");
    assert.equal(secretNamedIn("(the app needs AUTH_SECRET: start the local services…)"), "AUTH_SECRET");
    assert.equal(rememberSecret(fx.input, "APP_SECRET"), true);
    assert.equal(rememberSecret(fx.input, "APP_SECRET"), false);
    assert.match(autoEnv(fx.input).APP_SECRET, /^[0-9a-f]{64}$/);
  } finally {
    fx.done();
  }
});

test("secret names: keys and tokens yes, their URLs and ids no", () => {
  for (const k of ["APP_SECRET", "STRIPE_SECRET_KEY", "API_KEY", "JWT_TOKEN", "DB_PASSWORD"]) assert.ok(isSecretKey(k), k);
  for (const k of ["DATABASE_URL", "GITHUB_CLIENT_ID", "KEYCLOAK_URL", "PORT"]) assert.ok(!isSecretKey(k), k);
});
