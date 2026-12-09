// Small helpers for MCP tool results shared by the platform and share tools.
import type { McpToolResult } from "../core/context.ts";

export function jsonResult(data: Record<string, unknown>, text?: string): McpToolResult {
  return { content: [{ type: "text", text: text ?? JSON.stringify(data, null, 2) }], structuredContent: data };
}

export function errorResult(err: unknown): McpToolResult {
  return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
}

/** Runs a tool body, turning thrown errors (validation, 404s) into isError results. */
export async function toolResult(body: () => McpToolResult | Promise<McpToolResult>): Promise<McpToolResult> {
  try {
    return await body();
  } catch (err) {
    return errorResult(err);
  }
}
