// "Hide in captures" (SetupServiceImpl.setCaptureHide): CSS selectors kept in the machine-local setup.json,
// never in the repo's config; what the shot runtime can't put in a style rule is refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { parseHideSelector, SetupServiceImpl } from "../../../src/setup/service.ts";
import { readSetup, setupFile } from "../../../src/setup/store.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { Project } from "../../../src/shared/types.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const project = { id: "prj_1", slug: "demo", name: "Demo", root: "/tmp/demo", baseBranch: "main", updatedAt: "2026-10-01T00:00:00.000Z" } as Project;
const config = { version: 1, apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" } } } as unknown as VibeBoardConfig;

function harness() {
  const services = {
    projects: {
      get: (ref: string) => {
        if (ref !== project.id && ref !== project.slug) throw new HttpError(404, "Unknown project", "unknown_project");
        return project;
      },
      config: () => config,
      list: () => [project],
    },
    tasks: { get: () => null, list: () => [] },
  } as unknown as Partial<Services>;
  const ctx = createTestCtx(services);
  return { ctx, setup: new SetupServiceImpl(ctx) };
}

test("hiding adds a selector once, showing takes it off, and the rest of the setup stays", () => {
  const h = harness();
  try {
    h.setup.save(project.id, { budget: 40 });
    const hidden = h.setup.setCaptureHide(project.id, '  [data-testid="chat"]  ', true);
    assert.deepEqual(hidden.captureHide, ['[data-testid="chat"]']);
    assert.equal(hidden.budget, 40);
    h.setup.setCaptureHide(project.id, '[data-testid="chat"]', true);
    h.setup.setCaptureHide(project.id, "#cookie-banner > div", true);
    const file = setupFile(h.ctx.home, project.id);
    assert.deepEqual(readSetup(file)?.captureHide, ['[data-testid="chat"]', "#cookie-banner > div"]);
    assert.ok(h.ctx.events.some((e) => e.type === "setup.changed" && e.setup.captureHide?.length === 2));
    assert.deepEqual(h.setup.setCaptureHide(project.id, '[data-testid="chat"]', false).captureHide, ["#cookie-banner > div"]);
    // Taking off what is not there changes nothing.
    const before = readFileSync(file, "utf8");
    h.setup.setCaptureHide(project.id, ".nothing", false);
    assert.equal(readFileSync(file, "utf8"), before);
    // Saving other fields keeps the list.
    assert.deepEqual(h.setup.save(project.id, { budget: 30 }).captureHide, ["#cookie-banner > div"]);
  } finally {
    h.ctx.cleanup();
  }
});

test("a hide selector must be CSS that can't break out of the style rule", () => {
  assert.equal(parseHideSelector(" main  >  .toast "), "main > .toast");
  for (const bad of ["", "   ", 12, null, ".a { display: none }", ".a; .b", ".a /* x */", "</style>", "body", "*", "x".repeat(301)]) {
    assert.throws(
      () => parseHideSelector(bad),
      (e: HttpError) => e.status === 400 && e.code === "invalid_selector",
      String(bad),
    );
  }
});
