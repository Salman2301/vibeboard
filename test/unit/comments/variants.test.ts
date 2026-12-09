// A comment pins to one role variant of a screen (decision 13): its device is a variant key ("@member" = the app's
// first device as member), requests and mentions name variants as "desktop@member", and people read "desktop as member".
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseMentions, resolveMentions, type MentionLookup } from "../../../src/comments/mentions.ts";
import { CommentsServiceImpl } from "../../../src/comments/service.ts";
import type { DiscoveredFlow, IngestInput } from "../../../src/core/context.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { OWNER, rejectsWith } from "./fixtures.ts";

const CONFIG = {
  ...BOARD_CONFIG,
  apps: { web: { ...(BOARD_CONFIG.apps.web as object), devices: ["desktop", "mobile"] } },
  accounts: { admin: { title: "Admin" }, member: { title: "Member" } },
} as unknown as VibeBoardConfig;
const BILLING: DiscoveredFlow = { path: "e2e/billing.spec.ts", app: "web", name: "Billing", watch: [], roles: ["admin"], variantRoles: ["admin", "member"], screens: [{ name: "billing", screenId: "billing", via: null }] };

function pngFile(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

async function ingest(fx: BoardFixture, files: IngestInput["files"], role?: string) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: BILLING.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files, role });
}

test("mentions name a role variant: @screen@device@role, and @screen@@role on the first device", () => {
  const [onFirst, onMobile, plain] = parseMentions("see @billing@@member v2, @billing@Mobile@member and @billing@mobile.");
  assert.deepEqual([onFirst.kind === "screen" && onFirst.device, onFirst.kind === "screen" && onFirst.version, onFirst.raw], ["@member", 2, "@billing@@member v2"]);
  assert.equal(onMobile.kind === "screen" && onMobile.device, "mobile@member");
  assert.equal(plain.kind === "screen" && plain.device, "mobile");

  const lookup: MentionLookup = { screen: (id) => (id === "billing" ? { id: "billing", versions: 3, devices: { desktop: 3, mobile: 1, "@member": 2, "desktop@member": 2 } } : null), task: () => null };
  const [first, named, unknownRole, tooFar] = resolveMentions("@billing@@member v2 @billing@desktop@member v1 @billing@mobile@viewer v1 @billing@@member v3", lookup);
  assert.deepEqual([first.kind === "screen" && first.device, first.kind === "screen" && first.version], ["@member", 2]);
  assert.deepEqual([named.kind === "screen" && named.device, named.kind === "screen" && named.version], ["desktop@member", 1]);
  // A role the screen was never captured as: the device alone, without the version.
  assert.deepEqual([unknownRole.kind === "screen" && unknownRole.device, unknownRole.kind === "screen" && unknownRole.version, unknownRole.raw], ["mobile", null, "@billing@mobile"]);
  assert.deepEqual([tooFar.kind === "screen" && tooFar.device, tooFar.kind === "screen" && tooFar.version, tooFar.raw], ["@member", null, "@billing@@member"]);
});

test("a pin on a role variant: stored under its key, read as the device and role, and found by mentions", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    await fx.board.syncFlows(fx.project.id, [BILLING]);
    const admin = await ingest(fx, [{ name: "billing", path: pngFile([220, 30, 30, 255]) }]);
    const member = await ingest(fx, [{ name: "billing", path: pngFile([30, 30, 220, 255]) }], "member");
    const service = new CommentsServiceImpl(fx.ctx);
    fx.ctx.services.comments = service;
    const id = fx.project.id;

    assert.equal(service.storedDevice(id, "billing", "desktop@member"), "@member");
    assert.equal(service.storedDevice(id, "billing", "@Member"), "@member");
    assert.equal(service.storedDevice(id, "billing", "mobile@member"), "mobile@member");
    assert.equal(service.storedDevice(id, "billing", "desktop"), "");
    assert.throws(() => service.storedDevice(id, "billing", "desktop@"), /No device/);
    assert.throws(() => service.storedDevice(id, "billing", "desktop@Not A Role"), /No device/);

    const input = { screenId: "billing", x: 50, y: 50, text: "Members should not see the refund button" };
    const pinned = await service.withCurrentShot(id, input, "@member");
    assert.equal(pinned.shotId, member.shots[0].id);
    // The flow's own role is the plain key.
    assert.equal((await service.withCurrentShot(id, input, "@admin")).shotId, admin.shots[0].id);
    await rejectsWith(service.withCurrentShot(id, input, "mobile@member"), 409);

    const comment = service.create(id, pinned, OWNER);
    assert.equal(comment.device, "@member");
    assert.equal(service.deviceName(id, comment), "desktop as member");
    assert.equal(service.deviceName(id, { screenId: "billing", device: "" }), "desktop");

    const [mention] = service.mentions(id, "see @billing@desktop@member v1");
    assert.deepEqual([mention.kind === "screen" && mention.device, mention.kind === "screen" && mention.version], ["desktop@member", 1]);
  } finally {
    fx.cleanup();
  }
});
