// design.changed over the live event stream (src/daemon/sse.ts): the owner and guests who may see the project get it
// (it carries frame ids and versions only); guests of other projects do not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { eventForViewer } from "../../../src/daemon/sse.ts";
import type { DesignChangedEvent } from "../../../src/shared/design.ts";
import type { Viewer } from "../../../src/shared/types.ts";

const event: DesignChangedEvent = { type: "design.changed", projectId: "p1", frames: { frm_abcdefgh1234: 3, frm_gone00000001: null } };
const guest = (projectIds: string[]): Viewer => ({ role: "guest", name: "G", guestId: "g1", projectIds, canComment: false });

test("design.changed reaches the owner and guests of the project, not guests of other projects", () => {
  assert.deepEqual(eventForViewer({ role: "owner", name: "Alex", guestId: null, projectIds: "all", canComment: true }, event), event);
  assert.deepEqual(eventForViewer(guest(["p1"]), event), event);
  assert.equal(eventForViewer(guest(["p2"]), event), null);
});
