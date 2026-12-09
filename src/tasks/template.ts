// A small, HTML-free template engine for prompts:
//   {{name}} {{a.b}}                      values (missing → empty)
//   {{#if x}}…{{else}}…{{/if}}            truthy: non-empty string/list, true, non-zero number, object
//   {{#unless x}}…{{/unless}}
//   {{#each list}}…{{this}} {{this.x}} {{x}} {{@index}} {{@number}}…{{else}}…{{/each}}
// Inside #each, a bare name resolves against the item first, then the outer scopes.
import type { PromptVars } from "../core/context.ts";

type Value = PromptVars[string] | unknown;

type Node =
  | { kind: "text"; text: string }
  | { kind: "var"; path: string }
  | { kind: "if"; path: string; negate: boolean; then: Node[]; else: Node[] }
  | { kind: "each"; path: string; body: Node[]; else: Node[] };

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

const TAG = /\{\{\s*([#/]?)(\w+|@?[\w.]+|this(?:\.[\w.]+)?)?(?:\s+([^}]*?))?\s*\}\}/g;

interface Frame {
  node: Extract<Node, { kind: "if" | "each" }>;
  inElse: boolean;
}

/** Parse a template; throws TemplateError on unbalanced or unknown blocks. */
export function parseTemplate(source: string): Node[] {
  const root: Node[] = [];
  const stack: Frame[] = [];
  const target = (): Node[] => {
    const top = stack[stack.length - 1];
    if (!top) return root;
    if (top.node.kind === "if") return top.inElse ? top.node.else : top.node.then;
    return top.inElse ? top.node.else : top.node.body;
  };
  let last = 0;
  for (const match of source.matchAll(TAG)) {
    const [whole, sigil, word = "", arg = ""] = match;
    const index = match.index ?? 0;
    if (index > last) target().push({ kind: "text", text: source.slice(last, index) });
    last = index + whole.length;
    const line = lineOf(source, index);
    if (sigil === "#") {
      if (word !== "if" && word !== "unless" && word !== "each") throw new TemplateError(`Unknown block {{#${word}}} on line ${line}`);
      const path = arg.trim();
      if (!path) throw new TemplateError(`{{#${word}}} needs a variable on line ${line}`);
      const node: Frame["node"] = word === "each" ? { kind: "each", path, body: [], else: [] } : { kind: "if", path, negate: word === "unless", then: [], else: [] };
      target().push(node);
      stack.push({ node, inElse: false });
    } else if (sigil === "/") {
      const top = stack.pop();
      const expected = top ? (top.node.kind === "each" ? "each" : top.node.negate ? "unless" : "if") : null;
      if (!top || expected !== word) throw new TemplateError(`Unexpected {{/${word}}} on line ${line}${expected ? ` (open block is {{#${expected}}})` : ""}`);
    } else if (word === "else" && !arg) {
      const top = stack[stack.length - 1];
      if (!top || top.inElse) throw new TemplateError(`Unexpected {{else}} on line ${line}`);
      top.inElse = true;
    } else {
      target().push({ kind: "var", path: word });
    }
  }
  if (last < source.length) target().push({ kind: "text", text: source.slice(last) });
  const open = stack.pop();
  if (open) throw new TemplateError(`{{#${open.node.kind === "each" ? "each" : open.node.negate ? "unless" : "if"} ${open.node.path}}} is never closed`);
  return root;
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function lookup(scopes: Value[], meta: Record<string, Value>, path: string): Value {
  if (path.startsWith("@")) return meta[path];
  if (path === "this") return scopes[scopes.length - 1];
  const parts = path.startsWith("this.") ? path.slice(5).split(".") : path.split(".");
  const searchOrder = path.startsWith("this.") ? [scopes[scopes.length - 1]] : [...scopes].reverse();
  for (const scope of searchOrder) {
    const value = dig(scope, parts);
    if (value !== undefined) return value;
  }
  return undefined;
}

function dig(scope: Value, parts: string[]): Value {
  let value: Value = scope;
  for (const key of parts) {
    if (value == null || typeof value !== "object" || !(key in (value as object))) return undefined;
    value = (value as Record<string, Value>)[key];
  }
  return value;
}

export function truthy(value: Value): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  return Boolean(value);
}

function show(value: Value): string {
  if (value == null || value === false) return "";
  if (Array.isArray(value)) return value.map(show).filter(Boolean).join(", ");
  if (typeof value === "object") return "";
  return String(value);
}

function renderNodes(nodes: Node[], scopes: Value[], meta: Record<string, Value>): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") out += node.text;
    else if (node.kind === "var") out += show(lookup(scopes, meta, node.path));
    else if (node.kind === "if") {
      const yes = truthy(lookup(scopes, meta, node.path)) !== node.negate;
      out += renderNodes(yes ? node.then : node.else, scopes, meta);
    } else {
      const list = lookup(scopes, meta, node.path);
      const items = Array.isArray(list) ? list : [];
      if (!items.length) out += renderNodes(node.else, scopes, meta);
      items.forEach((item, i) => {
        out += renderNodes(node.body, [...scopes, item], { ...meta, "@index": i, "@number": i + 1, "@first": i === 0, "@last": i === items.length - 1 });
      });
    }
  }
  return out;
}

/** Render a template; collapses runs of 3+ blank lines left by empty sections. */
export function renderTemplate(source: string, vars: PromptVars): string {
  const text = renderNodes(parseTemplate(source), [vars], {});
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
