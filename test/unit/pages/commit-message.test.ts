// suggestCommitMessage (src/pages/commit-message.ts): the subject from the screens (else the file names) staged, at
// most 72 characters; the repo's conventional style when half of its recent subjects use it, with the type from the
// files and the branch and a scope when the repo uses scopes; the body with the screens and each file's kind letter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { commitType, conventionalStyle, isChore, isDocs, isTest, MAX_SUBJECT, suggestCommitMessage, type CommitMessageInput } from "../../../src/pages/commit-message.ts";

const input = (patch: Partial<CommitMessageInput>): CommitMessageInput => ({ files: [{ path: "src/app.ts", kind: "modified" }], screens: [], recent: [], branch: "main", ...patch });
const subject = (patch: Partial<CommitMessageInput>) => suggestCommitMessage(input(patch)).subject;

test("nothing staged: no suggestion", () => {
  assert.deepEqual(suggestCommitMessage(input({ files: [] })), { subject: "", body: "" });
});

test("the subject names up to three screens, then counts the rest", () => {
  assert.equal(subject({ screens: ["Checkout"] }), "Update Checkout screen");
  assert.equal(subject({ screens: ["Checkout", "Cart"] }), "Update Checkout and Cart screens");
  assert.equal(subject({ screens: ["Checkout", "Cart", "Login"] }), "Update Checkout, Cart and Login screens");
  assert.equal(subject({ screens: ["Checkout", "Cart", "Login", "Home", "Settings"] }), "Update Checkout, Cart, Login and 2 more screens");
  assert.equal(subject({ screens: ["Cart", "Cart", "Home"] }), "Update Cart and Home screens");
});

test("without screens the subject names the files, with a verb for all-new and all-deleted changes", () => {
  assert.equal(subject({}), "Update app.ts");
  assert.equal(subject({ files: [{ path: "src/a.ts", kind: "modified" }, { path: "web/b.tsx", kind: "added" }] }), "Update a.ts and b.tsx");
  assert.equal(subject({ files: [{ path: "src/a.ts", kind: "added" }, { path: "src/b.ts", kind: "added" }] }), "Add a.ts and b.ts");
  assert.equal(subject({ files: [{ path: "src/a.ts", kind: "deleted" }] }), "Remove a.ts");
  const many = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map((name) => ({ path: `src/${name}`, kind: "modified" as const }));
  assert.equal(subject({ files: many }), "Update a.ts, b.ts, c.ts and 2 more files");
  // Same name in two folders: named once.
  assert.equal(subject({ files: [{ path: "a/index.ts", kind: "modified" }, { path: "b/index.ts", kind: "modified" }] }), "Update index.ts");
});

test("the subject never passes 72 characters: fewer names, then a count, then a cut name", () => {
  const long = ["The very long checkout confirmation screen", "The account settings and billing screen", "Another one"];
  const fitted = subject({ screens: long });
  assert.ok(fitted.length <= MAX_SUBJECT, fitted);
  assert.equal(fitted, "Update The very long checkout confirmation screen and 2 more screens");
  assert.equal(subject({ screens: [`${"x".repeat(80)}`, `${"y".repeat(80)}`] }), "Update 2 screens");
  const one = subject({ screens: ["z".repeat(100)] });
  assert.equal(one.length, MAX_SUBJECT);
  assert.ok(one.endsWith("…"));
  const conventional = subject({ screens: long, recent: ["feat(ui): x", "fix(ui): y"] });
  assert.ok(conventional.length <= MAX_SUBJECT, conventional);
});

test("conventional style: only when at least half of the recent subjects use it; scoped when most of those do", () => {
  assert.equal(conventionalStyle([]), null);
  assert.equal(conventionalStyle(["Add x", "Fix y", "feat: z"]), null);
  assert.deepEqual(conventionalStyle(["Add x", "feat: z"]), { scoped: false });
  assert.deepEqual(conventionalStyle(["feat(ui): a", "fix(api)!: b", "chore: c"]), { scoped: true });
  assert.deepEqual(conventionalStyle(["feat(ui): a", "fix: b"]), { scoped: false });
  assert.equal(conventionalStyle(["Merge: something", "WIP", "feat:no space"]), null);
  assert.equal(subject({ screens: ["Checkout"], recent: ["feat: a", "fix: b"] }), "fix: update Checkout screen");
  assert.equal(subject({ screens: ["Checkout"], recent: ["Update a", "Update b"] }), "Update Checkout screen");
});

test("the conventional type: tests, docs, the branch's type, chores, new files, else fix", () => {
  const recent = ["feat: a", "fix: b"];
  assert.equal(subject({ recent, files: [{ path: "src/app.test.ts", kind: "modified" }, { path: "test/unit/x.ts", kind: "added" }] }), "test: update app.test.ts and x.ts");
  assert.equal(subject({ recent, files: [{ path: "README.md", kind: "modified" }, { path: "docs/plan.md", kind: "added" }] }), "docs: update README.md and plan.md");
  assert.equal(subject({ recent, files: [{ path: "package.json", kind: "modified" }, { path: "pnpm-lock.yaml", kind: "modified" }] }), "chore: update package.json and pnpm-lock.yaml");
  assert.equal(subject({ recent, files: [{ path: "src/new.ts", kind: "added" }, { path: "src/app.ts", kind: "modified" }] }), "feat: update new.ts and app.ts");
  assert.equal(subject({ recent }), "fix: update app.ts");
  assert.equal(subject({ recent, branch: "feature/cart" }), "feat: update app.ts");
  assert.equal(subject({ recent, branch: "refactor/cart" }), "refactor: update app.ts");
  assert.equal(subject({ recent, branch: "dev/cart" }), "fix: update app.ts");
  // Tests only wins over the branch's type.
  assert.equal(commitType([{ path: "src/a.spec.ts", kind: "modified" }], "feat/x"), "test");
  assert.equal(commitType([{ path: "src/a.ts", kind: "deleted" }], null), "fix");
});

test("a scope from the innermost shared folder that is not generic", () => {
  const recent = ["feat(board): a", "fix(pages): b", "chore(deps): c"];
  assert.equal(subject({ recent, files: [{ path: "src/pages/gitwork.ts", kind: "modified" }, { path: "src/pages/gitwork-routes.ts", kind: "modified" }] }), "fix(pages): update gitwork.ts and gitwork-routes.ts");
  assert.equal(subject({ recent, files: [{ path: "src/pages/a.ts", kind: "modified" }, { path: "src/board/b.ts", kind: "modified" }] }), "fix: update a.ts and b.ts");
  assert.equal(subject({ recent, files: [{ path: "web/src/board/panels/Git.tsx", kind: "modified" }] }), "fix(panels): update Git.tsx");
  assert.equal(subject({ recent, files: [{ path: "src/app.ts", kind: "modified" }] }), "fix: update app.ts");
});

test("the body lists the screens (wrapped at 72) and each file with its kind letter", () => {
  const body = suggestCommitMessage(
    input({
      screens: ["Checkout", "Cart"],
      files: [
        { path: "src/cart.ts", kind: "modified" },
        { path: "src/new.ts", kind: "added" },
        { path: "src/old.ts", kind: "deleted" },
        { path: "src/moved.ts", kind: "renamed" },
      ],
    }),
  ).body;
  assert.equal(body, "Screens: Checkout, Cart\n\nM src/cart.ts\nA src/new.ts\nD src/old.ts\nR src/moved.ts");
  const many = Array.from({ length: 25 }, (_, i) => `Screen number ${i + 1}`);
  const wrapped = suggestCommitMessage(input({ screens: many })).body.split("\n\n")[0];
  assert.ok(wrapped.split("\n").every((line) => line.length <= 72), wrapped);
  assert.match(wrapped.replace(/\n/g, " "), /Screen number 20 and 5 more$/);
  const files = Array.from({ length: 55 }, (_, i) => ({ path: `src/f${i}.ts`, kind: "modified" as const }));
  const lines = suggestCommitMessage(input({ files })).body.split("\n");
  assert.equal(lines.length, 51);
  assert.equal(lines.at(-1), "… and 5 more files");
  assert.equal(suggestCommitMessage(input({})).body, "M src/app.ts");
});

test("file classes: tests, docs and chores", () => {
  for (const path of ["src/a.test.ts", "src/a.spec.tsx", "test/unit/a.ts", "pkg/__tests__/a.js", "e2e/login.spec.ts", "x_test.go", "test_x.py"]) assert.ok(isTest(path), path);
  for (const path of ["src/app.ts", "src/testing.ts", "contest/a.ts"]) assert.ok(!isTest(path), path);
  for (const path of ["README.md", "docs/a.png", "guide.mdx", "LICENSE", "CHANGELOG"]) assert.ok(isDocs(path), path);
  for (const path of ["src/markdown.ts", "requirements.txt"]) assert.ok(!isDocs(path), path);
  for (const path of ["package.json", "yarn.lock", ".github/workflows/ci.yml", "tsconfig.base.json", "vite.config.ts", ".eslintrc.json", "Dockerfile"]) assert.ok(isChore(path), path);
  for (const path of ["src/config.ts", "src/package.ts"]) assert.ok(!isChore(path), path);
});
