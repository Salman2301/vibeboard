// The T3 keepalive does not drop the connection for a silence that was the Mac sleeping: the log had 52 "no answer
// to pings, reconnecting" in two days, each followed by "connected" two seconds later, most of them overnight.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pingVerdict } from "../../../src/t3/rpc.ts";

const I = 20_000;

test("pingVerdict: ping while the server answers, reconnect after 2.5 intervals of silence", () => {
  assert.equal(pingVerdict(100_000, 95_000, 80_000, I), "ping");
  assert.equal(pingVerdict(100_000, 100_000 - 2.5 * I - 1, 80_000, I), "reconnect");
});

test("pingVerdict: the first tick after the process slept resumes instead of reconnecting", () => {
  // Asleep for 15 minutes: the last tick and the last answer are both long ago.
  const now = 1_000_000;
  assert.equal(pingVerdict(now, now - 15 * 60_000, now - 15 * 60_000, I), "resume");
  // Awake and on time, but the server stayed silent through the window it got after the resume: reconnect.
  assert.equal(pingVerdict(now + 3 * I, now, now + 2 * I, I), "reconnect");
});
