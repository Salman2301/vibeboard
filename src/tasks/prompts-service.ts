// PromptsService: the built-in templates (./prompts/*.md), machine overrides (kv "prompt:<name>")
// and project overrides (<repo>/.vibeboard/prompts/<name>.md with optional front matter).
// Precedence: project > machine > default.
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError } from "../core/context.ts";
import type { Ctx, PromptsService, PromptVars } from "../core/context.ts";
import { now } from "../core/util.ts";
import type { Id, ModelSelection, PromptName, PromptTemplate, RuntimeMode } from "../shared/types.ts";
import { PROMPT_NAMES, isApprovalOnly } from "../shared/types.ts";
import { budgetFooter } from "./explore.ts";
import { PROMPT_META } from "./prompt-meta.ts";
import type { TaskStore } from "./store.ts";
import { parseTemplate, renderTemplate, TemplateError } from "./template.ts";

const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "prompts");
const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];

const DEFAULTS: Record<PromptName, string> = Object.fromEntries(
  PROMPT_NAMES.map((name) => [name, readFileSync(join(PROMPTS_DIR, `${name}.md`), "utf8").trim()]),
) as Record<PromptName, string>;

interface Override {
  body: string;
  model: ModelSelection | null;
  runtimeMode: RuntimeMode | null;
  updatedAt: string | null;
}

export function isPromptName(name: string): name is PromptName {
  return (PROMPT_NAMES as readonly string[]).includes(name);
}

/** "instanceId/model/effort=high/fast=true" → ModelSelection (model slugs may contain "/"). */
export function parseModel(text: string): ModelSelection | null {
  const parts = text.trim().split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const options: { id: string; value: string | boolean }[] = [];
  while (parts.length > 2 && /^[\w.-]+=/.test(parts[parts.length - 1])) {
    const [id, ...rest] = (parts.pop() as string).split("=");
    const raw = rest.join("=");
    options.unshift({ id, value: raw === "true" ? true : raw === "false" ? false : raw });
  }
  const [instanceId, ...model] = parts;
  return { instanceId, model: model.join("/"), ...(options.length ? { options } : {}) };
}

export function formatModel(model: ModelSelection): string {
  return [model.instanceId, model.model, ...(model.options ?? []).map((o) => `${o.id}=${o.value}`)].join("/");
}

function parseRuntimeMode(text: string | undefined): RuntimeMode | null {
  const mode = text?.trim();
  return mode && (RUNTIME_MODES as readonly string[]).includes(mode) ? (mode as RuntimeMode) : null;
}

/** Split optional `---` front matter (model, runtimeMode) from a project prompt file. */
function parseProjectFile(text: string): { body: string; model: ModelSelection | null; runtimeMode: RuntimeMode | null } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { body: text.trim(), model: null, runtimeMode: null };
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].replace(/^["']|["']$/g, "");
  }
  return {
    body: text.slice(match[0].length).trim(),
    model: fields.model ? parseModel(fields.model) : null,
    runtimeMode: parseRuntimeMode(fields.runtimeMode ?? fields["runtime-mode"]),
  };
}

function formatProjectFile(o: { body: string; model: ModelSelection | null; runtimeMode: RuntimeMode | null }): string {
  const front = [o.model ? `model: ${formatModel(o.model)}` : null, o.runtimeMode ? `runtimeMode: ${o.runtimeMode}` : null].filter(Boolean);
  return `${front.length ? `---\n${front.join("\n")}\n---\n` : ""}${o.body.trim()}\n`;
}

function validate(body: string): void {
  if (!body.trim()) throw new HttpError(400, "The template is empty", "invalid_template");
  try {
    parseTemplate(body);
  } catch (error) {
    if (error instanceof TemplateError) throw new HttpError(400, error.message, "invalid_template");
    throw error;
  }
}

/**
 * What must reach the agent even when a project or machine override predates it: the production-data
 * warning, and explore's budget rules. Appended when the template does not use the variable.
 */
export function withFooters(name: PromptName, body: string, text: string, vars: PromptVars): string {
  const uses = (variable: string) => new RegExp(`\\{\\{\\s*(#if\\s+|#unless\\s+)?${variable}\\s*\\}\\}`).test(body);
  const footers: string[] = [];
  if (typeof vars.productionData === "string" && vars.productionData && !uses("productionData")) footers.push(vars.productionData);
  if (name === "explore" && typeof vars.budget === "number" && !uses("budget")) footers.push(budgetFooter(vars.budget));
  return footers.length ? `${text.trimEnd()}\n\n${footers.join("\n\n")}` : text;
}

export type PreviewVars = (name: PromptName, projectId: Id, commentId: Id | null) => Promise<PromptVars>;

export class PromptsServiceImpl implements PromptsService {
  readonly #ctx: Ctx;
  readonly #store: TaskStore;
  readonly #previewVars: PreviewVars;

  constructor(ctx: Ctx, store: TaskStore, previewVars: PreviewVars) {
    this.#ctx = ctx;
    this.#store = store;
    this.#previewVars = previewVars;
  }

  list(projectId?: Id): PromptTemplate[] {
    return PROMPT_NAMES.map((name) => this.get(name, projectId));
  }

  get(name: PromptName, projectId?: Id): PromptTemplate {
    this.#check(name);
    const meta = PROMPT_META[name];
    const base = { name, title: meta.title, description: meta.description, variables: meta.variables };
    const project = projectId ? this.#projectOverride(name, projectId) : null;
    if (project) return { ...base, ...project, source: "project" };
    const machine = this.#machineOverride(name);
    if (machine) return { ...base, ...machine, source: "machine" };
    return { ...base, body: DEFAULTS[name], model: null, runtimeMode: null, updatedAt: null, source: "default" };
  }

  set(name: PromptName, body: string, scope: "machine" | "project", projectId?: Id, opts: { model?: ModelSelection | null; runtimeMode?: RuntimeMode | null } = {}): PromptTemplate {
    this.#check(name);
    validate(body);
    if (opts.runtimeMode != null && !RUNTIME_MODES.includes(opts.runtimeMode)) throw new HttpError(400, `runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`, "invalid_runtime_mode");
    if (opts.runtimeMode != null && isApprovalOnly(name)) throw new HttpError(400, `The ${name} prompt always asks first in the main checkout: it takes no runtime mode.`, "invalid_runtime_mode");
    if (scope === "project") {
      if (!projectId) throw new HttpError(400, "A project is needed for a project prompt", "project_required");
      const previous = this.#projectOverride(name, projectId);
      const file = this.#projectFile(projectId, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, formatProjectFile({ body, model: opts.model === undefined ? (previous?.model ?? null) : opts.model, runtimeMode: opts.runtimeMode === undefined ? (previous?.runtimeMode ?? null) : opts.runtimeMode }));
    } else {
      const previous = this.#machineOverride(name);
      const value: Override = {
        body: body.trim(),
        model: opts.model === undefined ? (previous?.model ?? null) : opts.model,
        runtimeMode: opts.runtimeMode === undefined ? (previous?.runtimeMode ?? null) : opts.runtimeMode,
        updatedAt: now(),
      };
      this.#store.kvSet(`prompt:${name}`, value);
    }
    this.#ctx.log.info("tasks: prompt saved", { name, scope, projectId });
    return this.get(name, projectId);
  }

  reset(name: PromptName, scope: "machine" | "project", projectId?: Id): PromptTemplate {
    this.#check(name);
    if (scope === "project") {
      if (!projectId) throw new HttpError(400, "A project is needed for a project prompt", "project_required");
      const file = this.#projectFile(projectId, name);
      if (existsSync(file)) unlinkSync(file);
    } else {
      this.#store.kvDelete(`prompt:${name}`);
    }
    return this.get(name, projectId);
  }

  render(name: PromptName, vars: PromptVars, projectId?: Id): string {
    const template = this.get(name, projectId);
    try {
      return withFooters(name, template.body, renderTemplate(template.body, vars), vars);
    } catch (error) {
      // A hand-edited override must not block sending: fall back to the built-in text.
      if (!(error instanceof TemplateError) || template.source === "default") throw error;
      this.#ctx.log.warn("tasks: prompt override is invalid, using the default", { name, source: template.source, error: error.message });
      return withFooters(name, DEFAULTS[name], renderTemplate(DEFAULTS[name], vars), vars);
    }
  }

  async preview(name: PromptName, projectId: Id, opts: { commentId?: Id; body?: string } = {}): Promise<string> {
    this.#check(name);
    if (opts.body !== undefined) validate(opts.body);
    const vars = await this.#previewVars(name, projectId, opts.commentId ?? null);
    const body = opts.body ?? this.get(name, projectId).body;
    return withFooters(name, body, renderTemplate(body, vars), vars);
  }

  #check(name: string): void {
    if (!isPromptName(name)) throw new HttpError(404, `Unknown prompt "${name}"`, "unknown_prompt");
  }

  #machineOverride(name: PromptName): Override | null {
    const value = this.#store.kvGet<Partial<Override> | null>(`prompt:${name}`, null);
    if (!value || typeof value.body !== "string" || !value.body.trim()) return null;
    return { body: value.body, model: value.model ?? null, runtimeMode: parseRuntimeMode(value.runtimeMode ?? undefined), updatedAt: value.updatedAt ?? null };
  }

  #projectFile(projectId: Id, name: PromptName): string {
    return join(this.#ctx.services.projects.get(projectId).root, ".vibeboard", "prompts", `${name}.md`);
  }

  #projectOverride(name: PromptName, projectId: Id): Override | null {
    let file: string;
    try {
      file = this.#projectFile(projectId, name);
    } catch {
      return null;
    }
    if (!existsSync(file)) return null;
    try {
      const parsed = parseProjectFile(readFileSync(file, "utf8"));
      if (!parsed.body) return null;
      return { ...parsed, updatedAt: statSync(file).mtime.toISOString() };
    } catch (error) {
      this.#ctx.log.warn("tasks: could not read a project prompt", { file, error: String(error) });
      return null;
    }
  }
}
