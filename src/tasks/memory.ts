// Project memory: short notes on what was learned about a project (a quirk, a required path, a
// wrong assumption), given to every agent vibeboard starts on it as the `memory` prompt variable. The
// owner writes them on the board (Capture → Project memory) or with `vibeboard memory`; agents save
// them with the MCP tool remember, so the next task starts where the last one finished learning.
// Kept on this machine in vibeboard's data folder (<home>/projects/<id>/memory.json), not in the repo:
// guidance for everyone who clones it goes in vibeboard.config.json agent.instructions.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../core/context.ts";
import { newId, now } from "../core/util.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { Author, Id, MemoryNote } from "../shared/types.ts";
import { accountEnv, accountsFile } from "../runner/accounts.ts";

export const MEMORY_MAX_NOTES = 60;
export const MEMORY_MAX_CHARS = 600;

interface MemoryFile {
  version: 1;
  notes: MemoryNote[];
}

export function memoryFile(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "memory.json");
}

function read(file: string): MemoryFile {
  if (!existsSync(file)) return { version: 1, notes: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const notes = (parsed as { notes?: unknown } | null)?.notes;
  if (!Array.isArray(notes)) throw new Error(`${file} needs a "notes" array`);
  return { version: 1, notes: notes.filter((n): n is MemoryNote => typeof n?.id === "string" && typeof n?.text === "string") };
}

function write(file: string, data: MemoryFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

/** The project's saved passwords: a note that contains one is refused. */
export function memorySecrets(home: string, projectId: Id, config: VibeBoardConfig | null): string[] {
  try {
    return accountEnv(config, accountsFile(home, projectId)).secrets;
  } catch {
    return [];
  }
}

/** The owner's notes first, then the agents', each oldest first. */
export function listMemory(file: string): MemoryNote[] {
  const notes = read(file).notes;
  return [...notes.filter((n) => n.source === "owner"), ...notes.filter((n) => n.source !== "owner")];
}

const normal = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!\s]+$/, "")
    .trim();

/** A saved password, or a "password: …" / "token = …" pair, in `text` (memory notes, setup proposals). */
export function looksLikeCredential(text: string, secrets: string[]): boolean {
  return secrets.some((s) => s && text.includes(s)) || /\b(password|passwd|api[_ -]?key|secret|token)\b\s*(is|[:=])\s*\S+/i.test(text);
}

/** One line of plain text, short, and never a credential. */
function clean(text: unknown, secrets: string[]): string {
  if (typeof text !== "string") throw new HttpError(400, "text must be a string.", "bad_request");
  const value = text.trim().replace(/\s*\n\s*/g, " ");
  if (!value) throw new HttpError(400, "Say what was learned: text is empty.", "bad_request");
  if (value.length > MEMORY_MAX_CHARS) throw new HttpError(400, `Keep a note under ${MEMORY_MAX_CHARS} characters (this one has ${value.length}): one thing learned, in a sentence or two.`, "bad_request");
  if (looksLikeCredential(value, secrets)) {
    throw new HttpError(400, "Project memory never holds credentials: sign-ins go in Sign-in accounts, secrets in the environment.", "bad_request");
  }
  return value;
}

/** Save a note; the same note again (case and spacing aside) returns the one saved before. */
export function addMemory(file: string, input: { text: unknown; author: Author; taskId?: Id | null }, secrets: string[] = []): { note: MemoryNote; duplicate: boolean } {
  const text = clean(input.text, secrets);
  const data = read(file);
  const same = data.notes.find((n) => normal(n.text) === normal(text));
  if (same) return { note: same, duplicate: true };
  if (data.notes.length >= MEMORY_MAX_NOTES) {
    throw new HttpError(409, `Project memory is full (${MEMORY_MAX_NOTES} notes). The owner removes or merges old notes on the board (Capture → Project memory).`, "memory_full");
  }
  const at = now();
  const note: MemoryNote = {
    id: newId("mem"),
    text,
    source: input.author.kind === "owner" ? "owner" : "agent",
    by: input.author.name || (input.author.kind === "owner" ? "Owner" : "Agent"),
    taskId: input.taskId ?? null,
    createdAt: at,
    updatedAt: at,
  };
  data.notes.push(note);
  write(file, data);
  return { note, duplicate: false };
}

export function updateMemory(file: string, id: Id, text: unknown, secrets: string[] = []): MemoryNote {
  const data = read(file);
  const note = data.notes.find((n) => n.id === id);
  if (!note) throw new HttpError(404, `No memory note "${id}".`, "not_found");
  note.text = clean(text, secrets);
  note.updatedAt = now();
  write(file, data);
  return note;
}

export function removeMemory(file: string, id: Id): void {
  const data = read(file);
  const next = data.notes.filter((n) => n.id !== id);
  if (next.length === data.notes.length) throw new HttpError(404, `No memory note "${id}".`, "not_found");
  write(file, { version: 1, notes: next });
}
