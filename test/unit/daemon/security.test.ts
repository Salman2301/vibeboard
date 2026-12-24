// Security checks for cross-site request blocking and shell-safe template interpolation.
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { isCrossSite } from "../../../src/daemon/server.ts";
import { fillShellTemplate } from "../../../src/runner/flowrun.ts";

function fakeReq(headers: Record<string, string>, remoteAddress = "127.0.0.1"): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

test("isCrossSite enforces scheme, exact publicUrl origin, and trusted x-forwarded-host", () => {
  const trusted = ["https://share.example.com"];
  // Exact configured publicUrl origin passes even when tunnel omits x-forwarded-proto.
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", origin: "https://share.example.com" }), trusted, false), false);
  // Mismatched scheme on publicUrl or Host header is refused.
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", origin: "http://share.example.com" }), trusted, false), true);
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", origin: "https://127.0.0.1:4747" }), [], false), true);
  // Matching Host + scheme passes.
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747" }), [], false), false);
  // Untrusted x-forwarded-host is ignored.
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", "x-forwarded-host": "evil.example.com", origin: "http://evil.example.com" }), trusted, false), true);
  // null origin and sec-fetch-site: cross-site are always refused.
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", origin: "null" }), trusted, true), true);
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", "sec-fetch-site": "cross-site", origin: "https://share.example.com" }), trusted, false), true);
  // Dev mode allows local loopback origins.
  assert.equal(isCrossSite(fakeReq({ host: "127.0.0.1:4747", origin: "http://localhost:5173" }), [], true), false);
});

test("fillShellTemplate quotes bare, double-quoted, single-quoted, and nested placeholders safely", () => {
  const vars = {
    checkout: "/tmp/my app; id",
    flows: "'flow a' 'flow b'",
    services: { web: { url: "http://127.0.0.1:3000?a=1&b=2" } },
    dollar: "a$(whoami)`ls`\"x'y",
  };
  assert.equal(fillShellTemplate("run ${checkout}", vars), "run '/tmp/my app; id'");
  assert.equal(fillShellTemplate('run "${checkout}/x"', vars), 'run "/tmp/my app; id/x"');
  assert.equal(fillShellTemplate("run '${checkout}/x'", vars), "run '/tmp/my app; id/x'");
  assert.equal(fillShellTemplate('echo "${dollar}"', vars), 'echo "a\\$(whoami)\\`ls\\`\\"x\'y"');
  assert.equal(fillShellTemplate("open ${services.web.url}", vars), "open 'http://127.0.0.1:3000?a=1&b=2'");
  assert.equal(fillShellTemplate("test ${flows}", vars, new Set(["flows"])), "test 'flow a' 'flow b'");
});
