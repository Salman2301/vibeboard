// After a local seed, the accounts it made (<role>@vibeboard.test, passwords from localEnv.env) become the roles'
// sign-ins, unless the owner already saved a complete one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { seededAccounts } from "../../../src/localenv/seeded.ts";

test("roles without a sign-in get the seeded email and the password from SEED_<ROLE>_PASSWORD", () => {
  const env = { DATABASE_URL: "file:/x.db", SEED_ADMIN_PASSWORD: "admin-pass-123", MEMBER_PASSWORD: "member-pass-123", SEED_MEMBER_EMAIL: "m@vibeboard.test" };
  assert.deepEqual(seededAccounts(["admin", "member", "viewer"], env, []), [
    { role: "admin", email: "admin@vibeboard.test", password: "admin-pass-123" },
    { role: "member", email: "m@vibeboard.test", password: "member-pass-123" },
  ]);
});

test("a complete saved sign-in stays the owner's; one missing its password is filled in", () => {
  const env = { SEED_ADMIN_PASSWORD: "admin-pass-123", SEED_MEMBER_PASSWORD: "member-pass-123" };
  const saved = [
    { id: "admin", email: "me@example.com", hasPassword: true },
    { id: "member", email: "member@vibeboard.test", hasPassword: false },
  ];
  assert.deepEqual(seededAccounts(["admin", "member"], env, saved), [{ role: "member", email: "member@vibeboard.test", password: "member-pass-123" }]);
});

test("a role whose dashes become underscores reads SEED_SHOP_OWNER_PASSWORD", () => {
  assert.deepEqual(seededAccounts(["shop-owner"], { SEED_SHOP_OWNER_PASSWORD: "pw-123456" }, []), [{ role: "shop-owner", email: "shop-owner@vibeboard.test", password: "pw-123456" }]);
});
