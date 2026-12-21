// What the working board reads: the version each screen shows, and the shared copy that is handed out while nothing changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBoardFixture } from "../../helpers/board.ts";

const OWNER = { role: "owner", name: "Owner", guestId: null, projectIds: "all", canComment: true } as const;
const FLOW = { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: [], roles: [], screens: ["a", "b", "c", "d", "e", "f"].map((id) => ({ name: id, screenId: id, via: null })) };

test("a screen shows its newest version on the branch, else on the base branch, else of any, per device", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [FLOW]);
    fx.repo.git("checkout", "-q", "-b", "work");
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const insert = fx.ctx.db.prepare(
      `INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, branch, tree, dirty, tainted, device, created_at, confirmed_at)
       VALUES (?, ?, ?, 'web', ?, 'r', 'h', 1, 1, 'baseline', 'current', '/x', ?, 't', 0, ?, ?, '2026-01-01', '2026-01-01')`,
    );
    const rows: { id: string; screen: string; device: string; version: number; branch: string | null; tainted: number }[] = [];
    for (const screen of ["a", "b", "c", "d", "e"])
      for (const device of ["", "mobile"])
        for (let version = 1, last = 3 + pick(6); version <= last; version++) {
          const row = { id: `${screen}-${device}-${version}`, screen, device, version, branch: ["work", "main", "other", null][pick(4)], tainted: pick(5) === 0 ? 1 : 0 };
          rows.push(row);
          insert.run(row.id, fx.project.id, screen, version, row.branch, row.tainted, device);
        }
    const board = await fx.board.board(fx.project.id);
    for (const screen of board.screens)
      for (const device of ["", "mobile"]) {
        const all = rows.filter((r) => r.screen === screen.id && r.device === device && !r.tainted).sort((x, y) => y.version - x.version);
        const wanted = all.find((r) => r.branch === "work") ?? all.find((r) => r.branch === "main") ?? all[0];
        const got = device === "" ? screen.current : (screen.devices[device]?.current ?? null);
        assert.equal(got?.id ?? null, wanted?.id ?? null, `${screen.id} on "${device}"`);
        if (device === "" && wanted) assert.equal(screen.badges.includes("from-base"), wanted.branch !== "work");
      }
    assert.ok(rows.length > 15);
  } finally {
    fx.cleanup();
  }
});

test("the shared board is one object until something changes, and never shows an old comment count", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [FLOW]);
    const first = await fx.board.sharedBoard(fx.project.id, OWNER);
    assert.equal(await fx.board.sharedBoard(fx.project.id, OWNER), first);
    fx.ctx.db
      .prepare("INSERT INTO comments (id, project_id, number, screen_id, x, y, text, author, approval, status, created_at, updated_at) VALUES ('c1', ?, 1, 'a', 1, 1, 't', '{}', 'approved', 'open', 't', 't')")
      .run(fx.project.id);
    const second = await fx.board.sharedBoard(fx.project.id, OWNER);
    assert.equal(second.screens.find((s) => s.id === "a")?.openComments, 1);
    // A guest's copy is their own: no paths, no git.
    const guest = await fx.board.sharedBoard(fx.project.id, { role: "guest", name: "G", guestId: "g", projectIds: [fx.project.id], canComment: true });
    assert.equal(guest.git, null);
    assert.equal(guest.project.root, "");
    assert.notEqual((await fx.board.sharedBoard(fx.project.id, OWNER)).git, null);
  } finally {
    fx.cleanup();
  }
});
