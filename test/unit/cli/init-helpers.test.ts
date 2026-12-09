// `vibeboard init --write-helpers`: a missing helper is written, a copy an earlier version generated (by the
// daemon's `replaces` fingerprints) is updated so the repo gets signIn()/expectAccess(), and an edited one is left.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Io } from "../../../src/cli/args.ts";
import { writeHelpers } from "../../../src/cli/commands/init.ts";
import { helperHash } from "../../../src/runner/helpers.ts";

const root = mkdtempSync(join(tmpdir(), "vibeboard-init-helpers-"));
after(() => rmSync(root, { recursive: true, force: true }));

function io(lines: string[]): Io {
  return { home: root, cwd: root, out: (l = "") => lines.push(l), err: (l = "") => lines.push(l), interactive: false, ask: async () => "" };
}

test("write-helpers writes a missing helper, replaces an unedited older copy and leaves an edited one", async () => {
  const older = "// an older generated helper\nexport const shot = 1;\n";
  const files = [
    { path: "e2e/vibeboard.ts", content: "// vibeboard-helper v2\n", replaces: [helperHash(older)] },
    { path: "web/vibeboard.ts", content: "// vibeboard-helper v2\n", replaces: [helperHash(older)] },
    { path: "app/vibeboard.ts", content: "// vibeboard-helper v2\n", replaces: [helperHash(older)] },
    { path: "same/vibeboard.ts", content: "// vibeboard-helper v2\n", replaces: [] },
  ];
  for (const dir of ["web", "app", "same"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "web/vibeboard.ts"), older.replace(/\n/g, "\r\n"));
  writeFileSync(join(root, "app/vibeboard.ts"), `${older}// my own change\n`);
  writeFileSync(join(root, "same/vibeboard.ts"), "// vibeboard-helper v2\n");
  const lines: string[] = [];
  await writeHelpers(io(lines), { get: async <T>() => ({ files }) as T }, { root, slug: "demo" });

  assert.equal(readFileSync(join(root, "e2e/vibeboard.ts"), "utf8"), "// vibeboard-helper v2\n", "a missing helper is written");
  assert.equal(readFileSync(join(root, "web/vibeboard.ts"), "utf8"), "// vibeboard-helper v2\n", "an unedited older copy (even with CRLF) is replaced");
  assert.match(readFileSync(join(root, "app/vibeboard.ts"), "utf8"), /my own change/, "an edited copy is left as is");
  assert.deepEqual(
    lines.map((l) => l.replace(/^\S+\s/, "")),
    ["Wrote e2e/vibeboard.ts", "Updated web/vibeboard.ts (an older generated copy)", "app/vibeboard.ts exists and differs; left as is", "same/vibeboard.ts is up to date"],
  );
});

test("write-helpers of an older daemon (no replaces) never overwrites an existing file", async () => {
  const dir = join(root, "old-daemon");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "vibeboard.ts"), "// whatever is there\n");
  const lines: string[] = [];
  await writeHelpers(io(lines), { get: async <T>() => ({ files: [{ path: "old-daemon/vibeboard.ts", content: "// new\n" }] }) as T }, { root, slug: "demo" });
  assert.equal(readFileSync(join(dir, "vibeboard.ts"), "utf8"), "// whatever is there\n");
  assert.match(lines[0], /exists and differs; left as is/);
});
