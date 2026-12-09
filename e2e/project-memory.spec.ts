// vibeboard: Project memory
// The project nav's Memory: what agents learned about the project (nothing yet on the seeded board), then a
// note the owner adds. The note is removed again after, so the flows that follow see an empty memory.
// String literals in getBy*/click are the board's step labels (the step before each shot): checks use regexes.
import { expect, test } from "@playwright/test";
import { apiGet, openBoard, ownerApi, paintOverTimesSince, parkMouse, PROJECT, shot } from "./vibeboard.ts";

const NOTE = "The demo server signs in any email: flows never need to sign up a new account.";

test("Project memory", async ({ page }, testInfo) => {
  const route = `/api/p/${encodeURIComponent(PROJECT)}/memory`;
  try {
    await openBoard(page);
    await page.getByRole("button", { name: "Memory", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /^Project memory$/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".memory")).toContainText("Nothing learned yet");
    await expect(dialog.getByRole("button", { name: /^Remember$/ })).toBeDisabled();
    await parkMouse(page);
    await shot(page, testInfo, "project-memory");

    await dialog.getByLabel(/^Add a note$/).fill(NOTE);
    const addedAt = Date.now();
    await dialog.getByRole("button", { name: "Remember" }).click();
    const note = dialog.locator(".memory__note", { hasText: NOTE });
    await expect(note).toBeVisible();
    await expect(dialog.getByLabel(/^Add a note$/)).toHaveValue("");
    await expect(dialog.locator(".memory")).not.toContainText("Nothing learned yet");
    await expect(note.getByRole("button", { name: /^Edit note$/ })).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // The note's time is the real one (it drifts on a warm instance): painted over.
    await paintOverTimesSince(page, addedAt);
    await parkMouse(page);
    await shot(page, testInfo, "project-memory-note");

    await dialog.getByRole("button", { name: /^Done$/ }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    const notes = await apiGet<{ id: string; text: string }[]>(route);
    const api = await ownerApi();
    try {
      for (const n of notes.filter((x) => x.text === NOTE)) await api.delete(`${route}/${encodeURIComponent(n.id)}`);
    } finally {
      await api.dispose();
    }
  }
});
