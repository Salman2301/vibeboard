// Which CodeMirror language mode a file gets: the daemon sends a language hint (CodeFile.language, from the
// extension); this maps it onto the modes the viewer bundles (lang-javascript, -css, -json, -html, -markdown) and
// falls back to plain text for the rest (still with line numbers and search). Pure, so it is unit-tested.
import type { CodeLanguage } from "../../../src/shared/types.ts";

export type EditorLanguage = "javascript" | "jsx" | "typescript" | "tsx" | "css" | "json" | "html" | "markdown" | "plain";

const MODES: Partial<Record<CodeLanguage, EditorLanguage>> = {
  javascript: "javascript",
  jsx: "jsx",
  typescript: "typescript",
  tsx: "tsx",
  css: "css",
  scss: "css",
  less: "css",
  json: "json",
  html: "html",
  xml: "html",
  vue: "html",
  svelte: "html",
  markdown: "markdown",
  mdx: "markdown",
};

export function editorLanguage(language: CodeLanguage | null | undefined): EditorLanguage {
  return (language && MODES[language]) || "plain";
}

/** The language of a path by its extension, for files the viewer names before the daemon answered. */
export function languageOfPath(path: string): EditorLanguage {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  if (["js", "mjs", "cjs"].includes(ext)) return "javascript";
  if (ext === "jsx") return "jsx";
  if (["ts", "mts", "cts"].includes(ext)) return "typescript";
  if (ext === "tsx") return "tsx";
  if (["css", "scss", "less"].includes(ext)) return "css";
  if (["json", "jsonc"].includes(ext)) return "json";
  if (["html", "htm", "xml", "svg", "vue", "svelte"].includes(ext)) return "html";
  if (["md", "mdx", "markdown"].includes(ext)) return "markdown";
  return "plain";
}
