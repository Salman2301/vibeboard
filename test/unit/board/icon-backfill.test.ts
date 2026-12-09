// The startup logo lookup for projects added before the finder existed, and the owner's choice winning over it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ProjectsServiceImpl } from "../../../src/board/projects.ts";
import { createBoardFixture } from "../../helpers/board.ts";

// A plain object: node:sqlite rows have no prototype, which deepEqual would compare as a different type.
const iconRow = (fx: Awaited<ReturnType<typeof createBoardFixture>>) => {
  const row = fx.ctx.db.prepare("SELECT icon, icon_checked FROM projects WHERE id = ?").get(fx.project.id) as { icon: string | null; icon_checked: number };
  return { icon: row.icon, icon_checked: row.icon_checked };
};

test("a project added with a logo on disk gets it, and is marked checked", async () => {
  const fx = await createBoardFixture({ "public/favicon.png": "png" });
  try {
    assert.equal(fx.project.icon, "public/favicon.png");
    assert.equal(iconRow(fx).icon_checked, 1);
  } finally {
    fx.cleanup();
  }
});

test("an existing project without a logo check gets one at startup", async () => {
  const fx = await createBoardFixture({});
  try {
    // An older database: no logo yet, not checked. A logo has appeared since.
    fx.ctx.db.prepare("UPDATE projects SET icon = NULL, icon_checked = 0 WHERE id = ?").run(fx.project.id);
    writeFileSync(join(fx.repo.root, "logo.svg"), "<svg/>");
    await (fx.ctx.services.projects as ProjectsServiceImpl).backfillIcons();
    assert.deepEqual(iconRow(fx), { icon: "logo.svg", icon_checked: 1 });
  } finally {
    fx.cleanup();
  }
});

test("a checked project is not looked at again", async () => {
  const fx = await createBoardFixture({});
  try {
    // Checked earlier with nothing found: a logo added later is not picked up by the backfill.
    fx.ctx.db.prepare("UPDATE projects SET icon = NULL, icon_checked = 1 WHERE id = ?").run(fx.project.id);
    writeFileSync(join(fx.repo.root, "logo.svg"), "<svg/>");
    await (fx.ctx.services.projects as ProjectsServiceImpl).backfillIcons();
    assert.deepEqual(iconRow(fx), { icon: null, icon_checked: 1 });
  } finally {
    fx.cleanup();
  }
});

test("an icon the owner cleared stays cleared through the backfill", async () => {
  const fx = await createBoardFixture({ "public/favicon.png": "png" });
  try {
    const projects = fx.ctx.services.projects as ProjectsServiceImpl;
    projects.update(fx.project.id, { icon: null });
    assert.deepEqual(iconRow(fx), { icon: null, icon_checked: 1 });
    // The backfill only looks at unchecked rows, so the cleared icon is not replaced with the png again.
    await projects.backfillIcons();
    assert.equal(iconRow(fx).icon, null);
  } finally {
    fx.cleanup();
  }
});
