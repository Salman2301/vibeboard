// MCP tool results: JSON results carry structured content, thrown errors become isError results.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpToolResult } from "../../../src/core/context.ts";
import { errorResult, jsonResult, toolResult } from "../../../src/platform/mcp-result.ts";

const textOf = (r: McpToolResult): string => {
  const first = r.content[0];
  return first?.type === "text" ? first.text : "";
};

test("jsonResult pretty-prints the data as text unless a text is given, and keeps it as structuredContent", () => {
  const data = { ok: true, count: 2 };
  assert.deepEqual(jsonResult(data), { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });
  assert.equal(textOf(jsonResult(data, "Done.")), "Done.");
});

test("errorResult takes an Error's message or the stringified value", () => {
  assert.deepEqual(errorResult(new Error("not found")), { content: [{ type: "text", text: "not found" }], isError: true });
  assert.equal(textOf(errorResult("plain")), "plain");
});

test("toolResult returns the body's result, and turns sync and async throws into error results", async () => {
  const ok = jsonResult({ a: 1 });
  assert.equal(await toolResult(() => ok), ok);
  assert.equal(await toolResult(async () => ok), ok);
  const sync = await toolResult(() => {
    throw new Error("bad input");
  });
  assert.deepEqual(sync, { content: [{ type: "text", text: "bad input" }], isError: true });
  const rejected = await toolResult(async () => Promise.reject(new Error("404")));
  assert.equal(rejected.isError, true);
  assert.equal(textOf(rejected), "404");
});
